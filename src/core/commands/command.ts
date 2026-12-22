import type { SyncedServer } from "../synced-server.ts";
import type { SyncReport } from "../sync-report.ts";

export abstract class Command {
  public readonly requestsSync: boolean = false;

  /** What the admin reads after a rate limit stops this Command. */
  public get interruptedAdvice(): string {
    return "Retry the command after sync resumes.";
  }

  /** The Server session persists state and translates DomainError into feedback. */
  public abstract execute(synced: SyncedServer, report: SyncReport): Promise<void>;
}
