// What the desktop says when a newer SGLang can be installed on a machine of the
// cluster, or was released. Each is said once.
const list = (names) =>
  names.length < 2
    ? names.join("")
    : names.slice(0, -1).join(", ") + " and " + names.at(-1);
const known = (version) => /^[0-9]+(\.[0-9]+){2}(\.post[0-9]+)?$/.test(version);

// The next thing to say about the daemon's status, given the keys of what was said.
function news(status, told = []) {
  const peers = Object.entries(status?.peers ?? {});
  const found = new Map();
  for (const [id, { online, name, engine }] of peers) {
    const { update, job } = engine ?? {};
    if (!online || !known(update) || job?.state === "installing") continue;
    found.set(update, [...(found.get(update) ?? []), name || id.slice(0, 8)]);
  }
  for (const [version, names] of found) {
    const key = "update " + version;
    if (told.includes(key)) continue;
    return {
      key,
      title: `SGLang ${version} is available`,
      body:
        peers.length === 1
          ? "Install it from MindCluster’s Cluster page."
          : `Install it on ${list(names)} from MindCluster’s Cluster page.`,
    };
  }
  const version = status?.peers?.[status.id]?.engine?.unsupported;
  const key = "release " + version;
  if (!known(version) || told.includes(key)) return null;
  return {
    key,
    title: `SGLang ${version} was released`,
    body: `MindCluster ${status.version} can’t install it yet. Look for a newer MindCluster in Settings.`,
  };
}

module.exports = { news };
