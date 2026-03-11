import { Router, type IRouter, type Request, type Response } from "express";
import { handleUpdate } from "../bot.js";

const router: IRouter = Router();

router.post("/telegram", (req: Request, res: Response) => {
  // Acknowledge immediately so Telegram doesn't retry
  res.sendStatus(200);
  // Process async without blocking the response
  void handleUpdate(req.body as Parameters<typeof handleUpdate>[0]);
});

export default router;
