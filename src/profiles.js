import { config } from "./config.js";

export const profileLabel = "agent-sandbox.profile";
const valid = name => typeof name === "string" && /^[a-z][a-z0-9_-]{0,62}$/.test(name);

// Strip a digest and/or tag without stripping the port of a private registry.
export function repository(image) {
  return image.split("@")[0].replace(/:[^/]+$/, "");
}

// Only tags in the operator's sandbox repository can opt in. Keep immutable
// IDs so a retag between discovery and container creation cannot swap images.
export function installedProfiles(images, base = config.sandbox.image) {
  const repo = repository(base);
  const baseTag = base.split("@")[0];
  const profiles = new Map([["default", base]]);
  for (const { Labels, RepoTags, Id } of images) {
    const name = Labels?.[profileLabel];
    if (!valid(name) || name === "default" || !Id) continue;
    const tag = `${repo}:${name}`;
    if (tag === baseTag || (baseTag === repo && name === "latest")) continue;
    if (RepoTags?.includes(tag)) profiles.set(name, Id);
  }
  return profiles;
}

export function assertProfileName(name) {
  if (!valid(name)) throw Object.assign(new Error("invalid sandbox profile name"), { status: 400 });
}

export function storedProfile(labels) {
  const name = labels?.[profileLabel] ?? "default";
  return valid(name) ? name : null;
}
