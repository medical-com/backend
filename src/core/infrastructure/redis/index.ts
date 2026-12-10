import { config } from "@/core/config";
import Redis from "ioredis";

const redis = new Redis(config.redis.url, {
	lazyConnect: config.env === "test",
});

redis.on("error", (error) => {
	console.error("Redis error:", error);
});

export default redis;
