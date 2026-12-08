import React from 'react';

export default function LoginHookPaths({ paths }) {
  return paths.map((path, index) => <React.Fragment key={path}>{index > 0 && '、'}<code>{path}</code></React.Fragment>);
}
