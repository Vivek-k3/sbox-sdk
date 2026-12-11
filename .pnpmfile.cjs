// tensorlake is flagged by GHSA-rqxj-g25x-4v9v, so it is never installed for
// development. sbox-sdk still declares it as an optional peer (the adapter
// lazy-loads it for templates.* only); hide that peer from the workspace
// install so pnpm does not auto-install it. The published manifest is untouched.
const readPackage = (pkg) => {
  if (pkg.name === "sbox-sdk" && pkg.peerDependencies?.tensorlake) {
    delete pkg.peerDependencies.tensorlake;
    delete pkg.peerDependenciesMeta?.tensorlake;
  }
  return pkg;
};

module.exports = { hooks: { readPackage } };
