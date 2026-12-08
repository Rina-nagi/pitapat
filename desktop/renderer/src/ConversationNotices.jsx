import React from 'react';
import LoginExpiryBanner from './LoginExpiryBanner.jsx';
import './live-feed-notice.css';

export default function ConversationNotices({ liveFeed, mobile, ...loginNotice }) {
  return <>
    <LoginExpiryBanner {...loginNotice} mobile={mobile} />
    {liveFeed === 'unsupported' && <p className={`live-feed-notice${mobile ? ' is-mobile' : ''}`} role="status">这里的消息不会实时更新，那台的后台升级以后才实时。</p>}
  </>;
}
