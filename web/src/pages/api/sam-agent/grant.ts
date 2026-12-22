import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { handleSamAgentGrant } from "@/lib/sam-agent/grant";

/** A SAM agent exchanges its OIDC token for a short-lived grant, or revokes it (src/lib/sam-agent/README.md). 404 unless configured. */
export const ALL: APIRoute = ({ request, locals }) => handleSamAgentGrant(env, request, locals.samAgent);
