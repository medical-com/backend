import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

import { requestContext } from "@/core/context/request-context";
import { normalizeClientIp } from "@/core/security/trust-proxy";

export const attachRequestContext: RequestHandler = (req, res, next) => {
	const requestId = randomUUID();
	const normalizedIp = normalizeClientIp(req.ip);

	res.setHeader("X-Request-ID", requestId);

	requestContext.run(
		{
			requestId,
			ipAddress: normalizedIp !== "unknown" ? normalizedIp : null,
			userAgent: req.get("user-agent")?.slice(0, 1024) ?? null,
		},
		() => next(),
	);
};
