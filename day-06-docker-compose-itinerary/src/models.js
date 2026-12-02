import mongoose from 'mongoose';

const { Schema } = mongoose;

const tripSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    city: { type: String, required: true, trim: true },
    countryCode: { type: String, required: true, uppercase: true, match: /^[A-Z]{2}$/ },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    collaborators: {
      type: [
        new Schema(
          {
            email: { type: String, required: true, lowercase: true },
            role: { type: String, enum: ['owner', 'editor', 'viewer'], required: true },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
  },
  { collection: 'trips', timestamps: true }
);

const itineraryItemSchema = new Schema(
  {
    tripId: { type: Schema.Types.ObjectId, ref: 'Trip', required: true, index: true },
    dayNumber: { type: Number, required: true, min: 1 },
    category: {
      type: String,
      enum: ['flight', 'lodging', 'activity', 'dining', 'transit'],
      required: true,
    },
    title: { type: String, required: true, trim: true },
    addedBy: { type: String, required: true, lowercase: true },
  },
  { collection: 'itinerary_items', timestamps: true }
);

export const Trip = mongoose.models.Trip || mongoose.model('Trip', tripSchema);
export const ItineraryItem =
  mongoose.models.ItineraryItem || mongoose.model('ItineraryItem', itineraryItemSchema);
