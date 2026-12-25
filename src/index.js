export function storageManager({ directory, stateFile, publicUrl }) {
  if (!directory) throw new Error("storageManager: `directory` is required");
  const config = { directory, ...(stateFile && { stateFile }), ...(publicUrl && { publicUrl }) };
  return {
    storage: { entrypoint: "emdash-storage-manager/storage", config },
    plugin: {
      id: "storage-manager", version: "0.1.0", format: "native",
      displayName: "Storage Manager",
      description: "Move media between local disk and S3-compatible storage.",
      entrypoint: "emdash-storage-manager/plugin",
      adminEntry: "emdash-storage-manager/admin",
      options: config,
    },
  };
}
