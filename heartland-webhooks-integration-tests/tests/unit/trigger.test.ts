import { triggerBody } from '../../src/trigger';

describe('triggerBody', () => {
  it('matches what parseTrigger reads: a top-level numeric id, nothing else', () => {
    expect(JSON.parse(triggerBody(42))).toEqual({ id: 42 });
  });
});
