import { z } from "zod";

export type SearchOptions = {
  baseURL: string;
  // Number of results requested from DeepSeek, clamped to 1–50.
  count: number;
  // Request full page content. Off by default because a single page can be very long.
  needContent: boolean;
  // IP address used to prefer localized results.
  localization?: string;
};

const DeepSeekSearchResultSchema = z.object({
  title: z.string(),
  url: z.string(),
  snippet: z.string(),
  summary: z.string(),
  content: z.string(),
  date: z.string().nullable(),
});

export const DeepSeekSearchResponseSchema = z.object({
  results: z.array(DeepSeekSearchResultSchema),
});
