// Vite configuration used only by scripts/notices/npm.mjs: the project's own configuration plus a
// plugin that records which node_modules files end up in the client bundle. The result is handed to
// the parent script through a global, because SvelteKit runs the client build in the same process.
import base from "../../vite.config.js";

const collector = {
  name: "skarzh-collect-shipped-modules",
  generateBundle(_options, bundle) {
    if (this.environment.config.build.ssr) return;
    const modules = (globalThis.__skarzhShippedModules ??= new Set());
    for (const output of Object.values(bundle)) {
      if (output.type !== "chunk") continue;
      for (const [id, info] of Object.entries(output.modules)) {
        if (info.renderedLength > 0) modules.add(id);
      }
    }
  },
};

export default (env) => {
  const config = typeof base === "function" ? base(env) : base;
  return { ...config, plugins: [...config.plugins, collector] };
};
