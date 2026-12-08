export const canEditMobileWindow = agent => Boolean(agent && !agent.residence && agent.transport === 'local');
