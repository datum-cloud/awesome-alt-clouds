import type { APIRoute } from "astro";
import { getClouds } from "../lib/data/clouds";
import { textResponse } from "../lib/endpoints";
import { renderLlmsFullTxt } from "../lib/llms";

export const GET: APIRoute = async () => textResponse(renderLlmsFullTxt(await getClouds()));
