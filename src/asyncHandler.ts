/*
 * Copyright 2026 La Growth Machine
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from "express";
import { logger, errorFields } from "./logger";

type AsyncRequestHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

/**
 * Express 4 n'attend pas la promesse d'un handler async : un rejet y devient un rejet non géré, qui
 * termine le process. Ce wrapper le remet à `next`, donc au middleware d'erreur, comme une exception
 * levée par un handler synchrone.
 */
export const asyncHandler = (handler: AsyncRequestHandler): RequestHandler => {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
};

/**
 * Statut 4xx d'une erreur imputable au client, telle que body-parser en lève pour un corps illisible
 * ou trop gros. `expose` fait foi, pas `status` seul : une AxiosError venue d'un appel sortant porte
 * aussi un `status`, qui est celui du service appelé et non celui à renvoyer.
 */
const clientErrorStatus = (error: unknown): number | undefined => {
  const { expose, status } = (error ?? {}) as { expose?: unknown; status?: unknown };
  if (expose === true && typeof status === "number" && status >= 400 && status < 500) {
    return status;
  }
  return undefined;
};

/**
 * Dernier middleware de l'application : toute erreur remontée par un handler donne un 500 journalisé
 * au lieu de la page d'erreur par défaut d'Express. Une erreur du client garde son statut 4xx.
 */
export const errorMiddleware: ErrorRequestHandler = (error, req, res, next) => {
  const clientStatus = clientErrorStatus(error);
  if (clientStatus !== undefined && !res.headersSent) {
    logger.warn(`${req.method} ${req.path} rejected`, { status: clientStatus, ...errorFields(error) });
    res.status(clientStatus).json({ error: "invalid_request" });
    return;
  }
  logger.error(`${req.method} ${req.path} failed`, errorFields(error));
  if (res.headersSent) {
    next(error);
    return;
  }
  res.status(500).json({ error: "server_error" });
};
