type Guest = {
  image: string;
  snapshot: string;
  daemon: string[];
  memoryMiB: number;
  hostModules: string[];
};

export type LanguageDefinition = {
  id: string;
  aliases: string[];
  backend: "cdp" | "qjs" | "go" | "unkernel";
  group: string;
  guest?: Guest;
  capabilities: {
    callPlan: boolean; expand: boolean; reuseAfterExit: boolean; stopWhileRunning: boolean;
    prepareBeforeRun?: boolean;
    breakpointsOnResume?: boolean;
    stdoutSnapshot?: "always" | "exit";
  };
};

function guest(id: string, command: string, options: Partial<Guest> & {
  aliases?: string[]; group?: string;
} = {}): LanguageDefinition {
  const group = options.group ?? id;
  return {
    id, group, backend: "unkernel", aliases: options.aliases ?? [],
    guest: {
      image: options.image ?? `lang-${group}.erofs`,
      snapshot: `snap-${group}.kwsnap.dr`,
      daemon: command.split(" "),
      memoryMiB: options.memoryMiB ?? 256,
      hostModules: options.hostModules ?? [],
    },
    capabilities: {
      ...reusable,
      stopWhileRunning: command.startsWith(gdb) || ["python", "java", "dart"].includes(id),
      prepareBeforeRun: ["java", "kotlin", "scala", "dart"].includes(id),
      breakpointsOnResume: ["php", "ruby", "csharp", "kotlin", "scala", "erlang", "elixir", "racket", "dart"].includes(id),
      stdoutSnapshot: command.startsWith(gdb) ? "always" : ["python", "java"].includes(id) ? "exit" : undefined,
    },
  };
}

const gdb = "python3 -u /opt/lc-debug/gdb_daemon.py";
const jvm = "-XX:TieredStopAtLevel=1 -XX:CICompilerCount=1 -cp";
const compiled = { hostModules: ["llvm"] };
const native = { callPlan: true, expand: true, reuseAfterExit: false, stopWhileRunning: false };
const reusable = { ...native, reuseAfterExit: true };
export const languages: LanguageDefinition[] = [
  { id: "javascript", aliases: ["js"], backend: "cdp", group: "javascript", capabilities: native },
  { id: "typescript", aliases: ["ts"], backend: "cdp", group: "typescript", capabilities: native },
  { id: "go", aliases: ["golang"], backend: "go", group: "go", capabilities: { ...reusable, stopWhileRunning: true, stdoutSnapshot: "always" } },
  guest("python", "python3 -u /opt/lc-debug/dbg_daemon.py", {
    aliases: ["python3", "python 3"], image: "base-thin.erofs",
  }),
  guest("java", `java -Xmx256m ${jvm} /opt/lc-debug/java LcJavaDaemon`, {
    memoryMiB: 384,
  }),
  guest("cpp", gdb, { ...compiled, aliases: ["c++"] }),
  guest("c", `${gdb} --lang c`, { ...compiled, group: "cpp" }),
  guest("rust", `${gdb} --lang rust`, { ...compiled, hostModules: ["llvm", "rustc"] }),
  guest("swift", `${gdb} --lang swift`, { ...compiled, hostModules: ["llvm", "swift-frontend"] }),
  guest("php", "php /opt/lc-debug/php/dbg_daemon.php"),
  guest("ruby", "ruby --disable-gems /opt/lc-debug/ruby/dbg_daemon.rb"),
  guest("csharp", "env DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 DOTNET_NOLOGO=1 dotnet /opt/lc-debug/csharp/LcCSharpDaemon.dll", { aliases: ["c#"], memoryMiB: 384 }),
  guest("kotlin", `java -Xmx384m ${jvm} /opt/lc-debug/kotlin:/opt/lc-debug/kotlin/* LcKotlinDaemon`, { memoryMiB: 512 }),
  guest("scala", `java -Xmx384m ${jvm} /opt/lc-debug/scala/classes:/opt/lc-debug/scala/* LcScalaDaemon`, { memoryMiB: 512 }),
  guest("dart", "/opt/dart/dart-sdk/bin/dartvm --enable-vm-service=0 --disable-service-auth-codes --no-dds /opt/lc-debug/dart/dbg_daemon.dart", { memoryMiB: 384 }),
  guest("erlang", "erl -noshell -pa /opt/lc-debug/erlang -s lc_dbg_daemon main", { image: "lang-beam.erofs" }),
  guest("elixir", "elixir /opt/lc-debug/elixir/dbg_daemon.exs", { image: "lang-beam.erofs" }),
  guest("racket", "/opt/racket/bin/racket /opt/lc-debug/racket/dbg_daemon.rkt"),
];

export const profiles = {
  dev: languages,
  full: languages,
  store: languages
    .filter(({ id }) => ["javascript", "typescript", "python", "java", "go", "c", "cpp"].includes(id))
    .map(spec => spec.backend === "cdp" ? { ...spec, backend: "qjs" as const, capabilities: reusable } : spec),
};

export function assetsFor(definitions: LanguageDefinition[]) {
  const files = new Set<string>();
  for (const { guest, backend } of definitions) {
    if (backend === "go") files.add("go_dbg.wasm");
    if (backend === "qjs") files.add("qjs_dbg.wasm");
    if (!guest) continue;
    files.add("unkernel.wasm").add(guest.image).add(guest.snapshot);
    if (guest.hostModules.length) files.add("wasi-manifest.json");
    for (const id of guest.hostModules) files.add(`${id}.wasm.dr`);
  }
  return [...files].sort();
}
