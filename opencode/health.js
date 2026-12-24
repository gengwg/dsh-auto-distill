// Which models answer. OpenCode starts the plugin once per open project, all in one
// process, so they share this instead of each finding out for itself.
export const health = { paused: new Map(), worked: new Map() }
