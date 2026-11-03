import { run, invokedDirectly, USAGE, type CliIO } from "./cli.js";
import { PlanError } from "./types.js";

const io: CliIO = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

const argv = process.argv.slice(2);

if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

if (invokedDirectly(import.meta.url)) {
  try {
    process.exitCode = run(argv, io);
  } catch (err) {
    if (err instanceof PlanError) {
      io.err(`amp: ${err.message}`);
      process.exit(err.exitCode);
    }
    throw err;
  }
}
