// FOUNDATION: Host command registry with unified modal/eligibility gating.
import { Service, type Context } from "@deepseek-ai/cordis";
import {
  modalState,
  type ModalState,
} from "../../shared/design-system/overlayLayer";

export type CommandId = string;

export type CommandDefinition = Readonly<{
  id: CommandId;
  title: string;
  run: () => void | Promise<void>;
  when?: (() => boolean) | undefined;
  /** May run while a modal dialog is open. */
  allowInModal?: boolean | undefined;
  /** May run while a navigation-visit dialog is the topmost modal. */
  allowInVisit?: boolean | undefined;
}>;

/** Host-only registration: opt-in `forPlugins` marks a command as part of the
 * public plugin contract. */
export type HostCommandDefinition = CommandDefinition &
  Readonly<{
    forPlugins?: boolean | undefined;
  }>;

export type Commands = Readonly<{
  /** Run a Buzz command by id if it is registered and eligible now.
   * Returns true when the command ran. Plugins can reach only public commands. */
  run(id: CommandId): boolean;
  /** Whether a Buzz command is registered and eligible to run now. */
  canRun(id: CommandId): boolean;
  /** Public command ids currently registered. */
  ids(): readonly CommandId[];
}>;

declare module "@deepseek-ai/cordis" {
  interface Context {
    commands: Commands;
  }
}

type StoredCommand = CommandDefinition & Readonly<{ forPlugins: boolean }>;

function commandEligible(command: StoredCommand, modal: ModalState) {
  if (
    modal &&
    !command.allowInModal &&
    !(modal === "visit" && command.allowInVisit)
  )
    return false;
  try {
    return !command.when || command.when();
  } catch (error) {
    console.error(`Command predicate failed: ${command.id}`, error);
    return false;
  }
}

function invokeCommand(command: StoredCommand) {
  try {
    void Promise.resolve(command.run()).catch((error) =>
      console.error(`Command failed: ${command.id}`, error),
    );
  } catch (error) {
    console.error(`Command failed: ${command.id}`, error);
  }
}

export class CommandsService extends Service implements Commands {
  private readonly hostCommands = new Map<CommandId, StoredCommand>();
  private readonly host: Window | undefined;

  constructor(
    ctx: Context,
    host: Window | undefined = typeof window === "undefined"
      ? undefined
      : window,
  ) {
    super(ctx, "commands");
    this.host = host;
    ctx.effect(() => () => {
      this.hostCommands.clear();
    });
  }

  private lookup(id: CommandId): StoredCommand | undefined {
    const command = this.hostCommands.get(id);
    if (!command) return undefined;
    if (this.ctx.pluginOwner && !command.forPlugins) return undefined;
    return command;
  }

  canRun(id: CommandId): boolean {
    const command = this.lookup(id);
    if (!command) return false;
    return commandEligible(command, modalState(this.host?.document));
  }

  run(id: CommandId): boolean {
    const command = this.lookup(id);
    if (!command) return false;
    if (!commandEligible(command, modalState(this.host?.document)))
      return false;
    invokeCommand(command);
    return true;
  }

  ids(): readonly CommandId[] {
    const plugin = !!this.ctx.pluginOwner;
    return Object.freeze(
      [...this.hostCommands.values()]
        .filter((command) => !plugin || command.forPlugins)
        .map((command) => command.id),
    );
  }

  /** Host composition only; not part of the injected plugin contract. */
  registerHost(command: HostCommandDefinition): () => void {
    if (!command.id) throw new Error("Command id must be non-empty");
    if (this.hostCommands.has(command.id))
      throw new Error(`Host command already registered: ${command.id}`);
    const entry: StoredCommand = Object.freeze({
      id: command.id,
      title: command.title,
      run: command.run,
      when: command.when,
      allowInModal: command.allowInModal,
      allowInVisit: command.allowInVisit,
      forPlugins: command.forPlugins === true,
    });
    this.hostCommands.set(entry.id, entry);
    return () => {
      if (this.hostCommands.get(entry.id) === entry)
        this.hostCommands.delete(entry.id);
    };
  }
}
