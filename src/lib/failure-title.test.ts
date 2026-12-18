import { ApiError, NetworkError } from '@/api/client';

import { failureTitle } from './failure-title';

const BUSY = 'The server is busy. Try again in a moment.';
const STARTING = 'The server is starting. Try again in a moment.';

describe('failureTitle', () => {
  it("says busy for a 503: the server's own, or a proxy's that carried no JSON", () => {
    expect(failureTitle(new ApiError(503, 'busy', 'request_timeout'), 'Failed')).toBe(BUSY);
    expect(failureTitle(new ApiError(503, 'Service Unavailable'), 'Failed')).toBe(BUSY);
  });

  // fe#610: a rating, goal or book action at the start gate says the server is starting.
  it('says starting for the start gate', () => {
    expect(
      failureTitle(new ApiError(503, 'the server is starting', 'server_starting'), 'Failed'),
    ).toBe(STARTING);
  });

  it("is the action's own failure for anything else", () => {
    expect(failureTitle(new ApiError(500, 'boom'), 'Failed')).toBe('Failed');
    expect(failureTitle(new NetworkError('offline'), 'Failed')).toBe('Failed');
  });
});
