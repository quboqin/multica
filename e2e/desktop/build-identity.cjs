const { createHash } = require("node:crypto");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

// Hash the actual output bytes, independent of the requested commit environment variable.
function desktopBuildIdentity(directory) {
  const hash = createHash("sha256");
  let files = 0;
  const visit = (relative) => {
    for (const entry of readdirSync(join(directory, relative), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile()) {
        hash.update(name).update("\0");
        hash.update(createHash("sha256").update(readFileSync(join(directory, name))).digest());
        files++;
      } else throw new Error("Unexpected non-file in desktop build output");
    }
  };
  visit("");
  return { sha256: hash.digest("hex"), files };
}
module.exports = { desktopBuildIdentity };
