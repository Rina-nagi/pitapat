export const phoneApiVersion = 'v1';
export const phoneApiRoute = route => `/api/${phoneApiVersion}${route.slice('/api'.length)}`;
export const apiUrl = (config, route) => config.baseUrl + (config.phone ? phoneApiRoute(route) : route);
