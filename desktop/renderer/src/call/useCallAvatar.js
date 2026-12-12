import { avatarFor } from '../avatars.js';
import useBlobUrl from './useBlobUrl.js';
import useCallRead from './useCallRead.js';

const readAvatar = (client, agentId) => client.readWindowAvatar(agentId);

export default function useCallAvatar(client, { agentId, name }) {
  return useBlobUrl(useCallRead(client, agentId, readAvatar)) || avatarFor(agentId, undefined, name);
}
