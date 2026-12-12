import '../src/theme.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import CallCapsule from '../src/call/CallCapsule.jsx';

createRoot(document.getElementById('root')).render(<CallCapsule bridge={window.mousecrew.capsule} />);
