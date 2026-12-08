import React from 'react';
import Button from '../Button.jsx';
import { ErrorState } from '../StatusMessage.jsx';
import { boardApiErrorMessage } from './board-api-error.js';

export default function ProjectPrefixError({ error, prefix, projects, onSuggestion }) {
  if (!error) return null;
  if (error.message !== 'prefix_taken' && error.code !== 'prefix_taken') return <ErrorState>{boardApiErrorMessage(error, '没能保存，请再试一次。')}</ErrorState>;
  const owner = projects.find(project => !project.archived && project.prefix === prefix);
  return <ErrorState>
    {prefix} 已经被{owner ? `「${owner.name}」` : '别的项目'}用了，换一个？
    {error.suggestion && <>比如 <Button variant="link" size="compact" type="button" className="project-prefix-suggestion" onClick={() => onSuggestion(error.suggestion)}>{error.suggestion}</Button></>}
  </ErrorState>;
}
