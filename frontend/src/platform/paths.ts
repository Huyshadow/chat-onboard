import path from 'node:path';

// Compared against root + sep, not root: plain startsWith(root) accepts a sibling like `${root}-evil/x`.
// Strictly below root: a caller that also accepts the root itself says so with its own equality check.
export const isInside = (root: string, p: string): boolean => p.startsWith(root + path.sep);
