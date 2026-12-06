import type { SyncedServer } from "../synced-server.ts";
import type { SyncReport } from "../sync-report.ts";

export abstract class Command {
  public readonly requestsSync: boolean = false;

  /** The Server session persists state and translates DomainError into feedback. */
  public abstract execute(synced: SyncedServer, report: SyncReport): Promise<void>;
}
