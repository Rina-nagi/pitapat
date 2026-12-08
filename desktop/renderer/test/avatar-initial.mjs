export const avatarInitial = src => decodeURIComponent(src.slice(src.indexOf(',') + 1)).match(/<text[^>]*>([^<]*)<\/text>/)?.[1];
