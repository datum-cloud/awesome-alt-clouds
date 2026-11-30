export interface WatchlistEntry {
  id: number;
  name: string;
  url: string;
  category: string;
  dateAdded: string;
  reasonNotQualifying: string;
  criteriaNeed: string;
  lastReviewed: string;
}

export { logoUrl as faviconUrl } from "./clouds";
