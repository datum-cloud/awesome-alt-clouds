import { defineCollection } from "astro:content";
import { z } from "astro/zod";
import { glob } from "astro/loaders";
import { PIXEL_ICONS } from "./lib/pixel-icons";

const blog = defineCollection({
  loader: glob({ pattern: "**/*.{md,mdx}", base: "./src/content/blog" }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    publishDate: z.coerce.date(),
    updatedDate: z.coerce.date().optional(),
    author: z.string(),
    tags: z.array(z.string()).default([]),
    draft: z.boolean().default(false),
    heroImage: z.string().optional(),
    /** Pixel icon shown on the blog index (see src/lib/pixel-icons.ts). */
    icon: z.enum(PIXEL_ICONS).optional(),
  }),
});

export const collections = { blog };
