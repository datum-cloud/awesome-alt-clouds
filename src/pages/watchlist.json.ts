import type { APIRoute } from "astro";
import { getWatchlist } from "../lib/data/watchlist";
import { jsonResponse } from "../lib/endpoints";

export const GET: APIRoute = async () => jsonResponse(await getWatchlist());
