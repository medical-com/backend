import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";

import Modules from "@/modules";

import { createServer } from "http";

import { config } from "@/core/config";
import { attachUser } from "@/core/http/middleware/attach-user";
import { errorHandler } from "@/core/http/middleware/error-handler";
import { notFoundHandler } from "@/core/http/middleware/not-found-handler";
import { attachRequestContext } from "@/core/http/middleware/request-context";
import { configureTrustProxy } from "@/core/security/trust-proxy";
import { createSocketServer } from "@/core/socket";
import { socketManager } from "@/core/socket/socket-manager";
import { setupBullBoard } from "@/core/infrastructure/mq/bull-board";

const app = express();

configureTrustProxy(app, config.trustProxy);

app.use(attachRequestContext);
app.use(helmet());

setupBullBoard(app);

app.use(cors());
app.use(express.json());
app.use(cookieParser());
app.use(attachUser);

export const server = createServer(app);
const io = createSocketServer(server);
socketManager.initialize(io);

new Modules(app);

app.use(notFoundHandler);
app.use(errorHandler);
