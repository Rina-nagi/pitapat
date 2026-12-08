const fields = ['permissions', 'localMcp', 'kimiCu', 'model', 'effort', 'compactKind', 'lifetick', 'wakeMessage', 'autoWash', 'autoWashActive', 'autoCompact', 'washRule', 'autoCompactAvailable', 'idleShutdown'];

export const pickWindowSettings = value => Object.fromEntries(fields.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
