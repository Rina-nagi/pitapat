import React, { useContext } from 'react';
import ActivityArc from './ActivityArc.jsx';
import { OrdinaryConversation } from './ordinaryConversation.js';
import ActivityLabel from './ActivityLabel.jsx';
import './activity-indicator.css';

export default function ActivityIndicator({ activity, disconnected = false, waiting = false }) {
  const arc = useContext(OrdinaryConversation);
  const live = Boolean(activity && activity.endedAt == null && !disconnected);
  if (!live) return null;
  return <section className="activity-indicator" aria-label="Activity"><div className="activity-heading" role="status"><ActivityArc animated={!waiting} arc={arc} /><ActivityLabel activity={activity} waiting={waiting} /></div></section>;
}
