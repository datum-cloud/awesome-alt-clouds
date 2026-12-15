import type { CloudWithSlug } from "./clouds";
import { getClouds } from "./data/clouds";
import { getPublishableProfiles, type CloudProfile, type ProfileStatus } from "./data/profiles";

export {
  getProfile,
  getProfiles,
  getPublishableProfiles,
  isProfilePublished,
  type CloudProfile,
  type CloudUpdate,
  type ProfileStatus,
} from "./data/profiles";

export function getProfileStatus(profile: CloudProfile): ProfileStatus {
  return profile.data.status ?? "draft";
}

export async function getFeaturedSlugs(): Promise<Set<string>> {
  const profiles = await getPublishableProfiles();
  return new Set(profiles.map((p) => p.id));
}

export async function getFeaturedClouds(): Promise<CloudWithSlug[]> {
  const [featuredSet, clouds] = await Promise.all([getFeaturedSlugs(), getClouds()]);
  return clouds.filter((c) => featuredSet.has(c.slug));
}

/**
 * Merges base cloud data with optional profile fields.
 * The cloud row wins for canonical fields (name, url, description, score, categories);
 * the profile wins for enrichment fields (headquarters, regions, etc.).
 */
export interface MergedCloud extends CloudWithSlug {
  status?: ProfileStatus;
  headquarters?: string;
  foundedYear?: number;
  regions?: string[];
  services?: string[];
  openSource?: boolean;
  pricingModel?: "hourly" | "monthly" | "usage-based" | "subscription" | "mixed";
  socials?: {
    x?: string;
    linkedin?: string;
    github?: string;
    website?: string;
  };
  logo?: string;
  tagline?: string;
}

export function mergeCloudWithProfile(
  cloud: CloudWithSlug,
  profile: CloudProfile | undefined
): MergedCloud {
  if (!profile) return cloud;
  const data = profile.data;
  return {
    ...cloud,
    status: getProfileStatus(profile),
    headquarters: data.headquarters,
    foundedYear: data.foundedYear,
    regions: data.regions,
    services: data.services,
    openSource: data.openSource,
    pricingModel: data.pricingModel,
    socials: data.socials,
    logo: data.logo,
    tagline: data.tagline,
  };
}

/**
 * All clouds merged with their profile when it is publishable (for compare, exports, etc.).
 * Drafts stay out, through the same publish gate as the list and the detail pages.
 */
export async function getAllMergedClouds(clouds?: CloudWithSlug[]): Promise<MergedCloud[]> {
  const [list, profiles] = await Promise.all([clouds ?? getClouds(), getPublishableProfiles()]);
  const profileBySlug = new Map(profiles.map((p) => [p.id, p]));
  return list.map((cloud) => mergeCloudWithProfile(cloud, profileBySlug.get(cloud.slug)));
}
