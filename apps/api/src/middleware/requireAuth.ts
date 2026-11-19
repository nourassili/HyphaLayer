import type { Request, Response, NextFunction } from "express";
import { auth } from "../auth.ts";
import { fromNodeHeaders } from "better-auth/node";

export interface AuthedRequest extends Request {
  session: { userId: string; orgId: string; role: string };
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });

    if (!session?.session || !session?.user) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    // Attach to request for downstream handlers
    (req as AuthedRequest).session = {
      userId: session.user.id,
      orgId: (session.session as { activeOrganizationId?: string }).activeOrganizationId ?? "",
      role: "analyst", // resolved from org membership in full implementation
    };

    next();
  } catch {
    res.status(401).json({ error: "Unauthorized" });
  }
}
