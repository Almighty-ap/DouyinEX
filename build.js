import { build } from "esbuild";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  existsSync,
} from "node:fs";
import path from "node:path";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const header = readFileSync("src/header.txt", "utf8").replace(
  "__VERSION__",
  pkg.version
);

const VIRTUAL_ID = "virtual:dyex-modules";
const VIRTUAL_NS = "dyex-module-discovery";

function createModuleDiscoveryPlugin(packagesRoot = path.resolve("src/packages")) {
  return {
    name: "dyex-module-discovery",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^virtual:dyex-modules$/ }, () => ({
        path: VIRTUAL_ID,
        namespace: VIRTUAL_NS,
      }));

      pluginBuild.onLoad({ filter: /.*/, namespace: VIRTUAL_NS }, () => {
        const entries = existsSync(packagesRoot)
          ? readdirSync(packagesRoot, { withFileTypes: true })
              .filter((d) => d.isDirectory())
              .map((d) => d.name)
              .sort((a, b) => a.localeCompare(b))
          : [];

        const moduleFiles = [];
        for (const dir of entries) {
          const filePath = path.join(packagesRoot, dir, "module.js");
          if (existsSync(filePath)) {
            moduleFiles.push({
              dir,
              importPath: `./src/packages/${dir}/module.js`,
              absPath: filePath,
            });
          }
        }

        if (!moduleFiles.length) {
          return {
            contents: "export default [];\n",
            loader: "js",
            resolveDir: process.cwd(),
            watchDirs: existsSync(packagesRoot) ? [packagesRoot] : [],
          };
        }

        const imports = moduleFiles
          .map((m, i) => `import * as m${i} from ${JSON.stringify(m.importPath)};`)
          .join("\n");
        const refs = moduleFiles.map((_, i) => `...unwrap(m${i})`).join(", ");

        const contents = `${imports}

function unwrap(ns) {
  if (!ns) return [];
  const val = "default" in ns ? ns.default : (Array.isArray(ns.modules) ? ns.modules : ns.module);
  if (Array.isArray(val)) return val.filter(Boolean);
  return val && typeof val === "object" ? [val] : [];
}

export default [${refs}];
`;

        return {
          contents,
          loader: "js",
          resolveDir: process.cwd(),
          watchDirs: [packagesRoot],
          watchFiles: moduleFiles.map((m) => m.absPath),
        };
      });
    },
  };
}

mkdirSync("dist", { recursive: true });

const result = await build({
  entryPoints: ["src/main.js"],
  bundle: true,
  format: "iife",
  target: "es2020",
  write: false,
  loader: { ".css": "text" },
  legalComments: "none",
  define: {
    __DYEX_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [createModuleDiscoveryPlugin()],
});

writeFileSync(
  "dist/douyinex.user.js",
  header + "\n" + result.outputFiles[0].text
);
console.log("built dist/douyinex.user.js v" + pkg.version);
