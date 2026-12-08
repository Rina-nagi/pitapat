export const swap = route => (route.startsWith('/api/') ? `/api/v1${route.slice(4)}` : route);
export const splice = route => '/api/v1' + route.slice(4);
