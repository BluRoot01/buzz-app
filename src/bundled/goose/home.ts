import { REQUEST_TIMEOUT_MS, type GooseHost } from "./goose";
import script from "./goose-home.sh?raw";

const homes = new WeakMap<GooseHost, Promise<string>>();

/** The environment that puts a goose in Buzz's own goose home, which
 * `goose-home.sh` makes once for each host, or again after it fails. */
export async function homeEnv(
  host: GooseHost,
): Promise<{ GOOSE_PATH_ROOT: string }> {
  let home = homes.get(host);
  if (!home) {
    home = make(host);
    homes.set(host, home);
    home.catch(() => homes.delete(host));
  }
  return { GOOSE_PATH_ROOT: await home };
}

async function make({ spawn }: GooseHost) {
  let stdout = "";
  let stderr = "";
  const process = await spawn("goose-home", {
    args: [script, "goose-home.sh"],
    onStdout: (data) => {
      stdout += data;
    },
    onStderr: (data) => {
      stderr += data;
    },
  });
  const timer = setTimeout(() => void process.kill(), REQUEST_TIMEOUT_MS);
  const code = await process.exited.finally(() => clearTimeout(timer));
  const home = stdout.trim();
  if (code !== 0 || !home)
    throw new Error(
      `Buzz couldn't make its goose home: ${stderr.trim() || `exit ${code}`}`,
    );
  return home;
}
