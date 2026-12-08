import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const SEATING_SLOTS = ['18:00', '19:30', '21:00'];
export const SLOT_CAPACITY = 12;
export const MIN_PARTY_SIZE = 1;
export const MAX_PARTY_SIZE = 8;
export const CANCELLATION_CUTOFF_MS = 2 * 60 * 60 * 1000; // 2 hours

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class DomainError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function computeSlotTimestampMs(date, slot) {
  const iso = `${date}T${slot}:00.000Z`;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    throw new DomainError(400, 'INVALID_DATE_OR_SLOT', 'Invalid date or seating slot');
  }
  return ms;
}

function slotStatus(remainingSeats) {
  if (remainingSeats <= 0) return 'FULL';
  if (remainingSeats <= 4) return 'LIMITED';
  return 'OPEN';
}

function hashPayload(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export class ReservationStore extends EventEmitter {
  constructor({ nowProvider = () => Date.now() } = {}) {
    super();
    this.nowProvider = nowProvider;
    this.reservations = new Map();
    this.bookedByDateSlot = new Map();
    this.idempotency = new Map();
    this._nextId = 1;
  }

  _slotKey(date, slot) {
    return `${date}|${slot}`;
  }

  _getBookedSeats(date, slot) {
    return this.bookedByDateSlot.get(this._slotKey(date, slot)) ?? 0;
  }

  _validateDate(date) {
    if (typeof date !== 'string' || !DATE_RE.test(date)) {
      throw new DomainError(400, 'INVALID_DATE', 'date must be YYYY-MM-DD');
    }
    const parsed = Date.parse(`${date}T00:00:00.000Z`);
    if (Number.isNaN(parsed)) {
      throw new DomainError(400, 'INVALID_DATE', 'date is not a valid calendar date');
    }
  }

  _validateSlot(slot) {
    if (!SEATING_SLOTS.includes(slot)) {
      throw new DomainError(400, 'INVALID_SLOT', `slot must be one of: ${SEATING_SLOTS.join(', ')}`);
    }
  }

  _validatePartySize(partySize) {
    if (!Number.isInteger(partySize) || partySize < MIN_PARTY_SIZE || partySize > MAX_PARTY_SIZE) {
      throw new DomainError(
        400,
        'INVALID_PARTY_SIZE',
        `partySize must be an integer between ${MIN_PARTY_SIZE} and ${MAX_PARTY_SIZE}`
      );
    }
  }

  getSlotSnapshot(date, slot) {
    this._validateDate(date);
    this._validateSlot(slot);
    const bookedSeats = this._getBookedSeats(date, slot);
    const remainingSeats = Math.max(0, SLOT_CAPACITY - bookedSeats);
    return {
      capacity: SLOT_CAPACITY,
      bookedSeats,
      remainingSeats,
      maxPartySizeAvailable: Math.min(MAX_PARTY_SIZE, remainingSeats),
      status: slotStatus(remainingSeats)
    };
  }

  getAvailability({ date, partySize } = {}) {
    this._validateDate(date);
    if (partySize !== undefined) {
      this._validatePartySize(partySize);
    }

    const slots = {};
    for (const slot of SEATING_SLOTS) {
      const snap = this.getSlotSnapshot(date, slot);
      slots[slot] = {
        ...snap,
        ...(partySize !== undefined ? { canAccommodate: snap.remainingSeats >= partySize } : {})
      };
    }

    return { date, ...(partySize !== undefined ? { partySize } : {}), slots };
  }

  createReservation({ userId, guestName, date, slot, partySize, idempotencyKey }) {
    if (typeof userId !== 'string' || userId.trim().length === 0) {
      throw new DomainError(401, 'UNAUTHORIZED', 'Authenticated userId required');
    }
    if (typeof guestName !== 'string' || guestName.trim().length === 0) {
      throw new DomainError(400, 'INVALID_GUEST_NAME', 'guestName is required');
    }
    this._validateDate(date);
    this._validateSlot(slot);
    this._validatePartySize(partySize);

    const trimmedName = guestName.trim();
    const canonical = { guestName: trimmedName, date, slot, partySize };
    const reqHash = hashPayload(canonical);

    if (idempotencyKey) {
      const idemKey = `${userId}:${idempotencyKey}`;
      const existing = this.idempotency.get(idemKey);
      if (existing) {
        if (existing.hash !== reqHash) {
          throw new DomainError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key already used with a different reservation payload'
          );
        }
        return { reservation: existing.reservation, replayed: true };
      }
    }

    const bookedSeats = this._getBookedSeats(date, slot);
    const remainingSeats = SLOT_CAPACITY - bookedSeats;
    if (partySize > remainingSeats) {
      throw new DomainError(
        409,
        'SLOT_CAPACITY_EXCEEDED',
        `Requested partySize (${partySize}) exceeds remaining seats (${remainingSeats}) for ${date} ${slot}`,
        { remainingSeats, requestedPartySize: partySize }
      );
    }

    const updatedBooked = bookedSeats + partySize;
    this.bookedByDateSlot.set(this._slotKey(date, slot), updatedBooked);

    const slotTs = computeSlotTimestampMs(date, slot);
    const cancellationDeadline = new Date(slotTs - CANCELLATION_CUTOFF_MS).toISOString();
    const reservation = {
      id: `res_${String(this._nextId++).padStart(4, '0')}`,
      userId,
      guestName: trimmedName,
      date,
      slot,
      partySize,
      status: 'CONFIRMED',
      createdAt: new Date(this.nowProvider()).toISOString(),
      cancellationDeadline
    };

    this.reservations.set(reservation.id, reservation);
    if (idempotencyKey) {
      this.idempotency.set(`${userId}:${idempotencyKey}`, { hash: reqHash, reservation });
    }

    const slotState = this.getSlotSnapshot(date, slot);
    this.emit('reservation.confirmed', { reservation, slotState });
    return { reservation, replayed: false };
  }

  cancelReservation({ reservationId, actorUserId, actorRole = 'diner', nowMs = this.nowProvider() }) {
    const reservation = this.reservations.get(reservationId);
    if (!reservation) {
      throw new DomainError(404, 'RESERVATION_NOT_FOUND', `Reservation ${reservationId} not found`);
    }

    if (actorRole !== 'host' && reservation.userId !== actorUserId) {
      throw new DomainError(403, 'FORBIDDEN', 'Cannot cancel another user reservation');
    }

    if (reservation.status === 'CANCELLED') {
      throw new DomainError(409, 'ALREADY_CANCELLED', 'Reservation is already cancelled');
    }

    const slotTs = computeSlotTimestampMs(reservation.date, reservation.slot);
    if (slotTs - nowMs < CANCELLATION_CUTOFF_MS) {
      throw new DomainError(
        409,
        'CANCELLATION_WINDOW_CLOSED',
        'Cancellations are not permitted within 2 hours of seating time',
        { cancellationDeadline: reservation.cancellationDeadline }
      );
    }

    const currentBooked = this._getBookedSeats(reservation.date, reservation.slot);
    const updatedBooked = Math.max(0, currentBooked - reservation.partySize);
    this.bookedByDateSlot.set(this._slotKey(reservation.date, reservation.slot), updatedBooked);

    reservation.status = 'CANCELLED';
    reservation.cancelledAt = new Date(nowMs).toISOString();

    const slotState = this.getSlotSnapshot(reservation.date, reservation.slot);
    this.emit('reservation.cancelled', { reservation, slotState });
    return reservation;
  }
}
