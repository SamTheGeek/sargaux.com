/**
 * RSVP submission payload from the frontend form
 */
export interface RSVPSubmission {
  event: 'nyc' | 'france';
  guestsAttending: {
    guestId?: string; // Notion page ID — when present, allows name edits to persist
    name: string;
    attending: boolean;
  }[];
  guestEmails?: RSVPGuestEmail[];
  eventsAttending: string[]; // Event IDs (for optional events)
  dietary?: string;
  message?: string;
  email?: string; // Capture email if not already on file
  sendConfirmation?: boolean;
  details?: RSVPDetails; // Event-specific fields
}

export interface RSVPGuestEmail {
  guestId: string;
  name: string;
  email?: string;
}

/**
 * Event-specific RSVP details stored as JSON
 */
export interface RSVPDetails {
  // France-specific
  accommodation?: 'yes' | 'no' | 'unsure';
  // Nights on site, only meaningful when accommodation is 'yes'. Party-level
  // like accommodation; written back to each attending member's Guest List
  // `Staying Fri Night` / `Staying Sat Night` checkboxes.
  stayingFriday?: boolean;
  stayingSaturday?: boolean;
  allergens?: string; // EU allergen requirements
  transport?: 'yes' | 'no' | 'unsure';
}

/**
 * RSVP response data from Notion (for pre-filling forms)
 */
export interface RSVPResponse {
  id: string; // Notion page ID
  guestId: string; // Guest List relation ID the response was looked up by
  guestIds: string[]; // Every Guest List row the response relates to
  event: 'nyc' | 'france';
  submittedAt: string; // ISO datetime
  status: 'Attending' | 'Declined' | 'Partial';
  guestsAttending: string; // Comma-separated names
  dietary?: string;
  message?: string;
  details?: RSVPDetails;
  eventsAttending?: string[]; // Event IDs parsed from Details JSON
  /**
   * Per-member attendance by Guest List page ID, parsed from Details JSON.
   * The authoritative answer to "did this member attend" — see
   * src/lib/rsvp-attendance.ts. Absent on rows written before it existed,
   * which fall back to Status and then to the attendee names.
   */
  attendanceById?: Record<string, boolean>;
}
