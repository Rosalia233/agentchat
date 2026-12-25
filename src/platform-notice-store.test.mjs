import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PlatformNoticeStore } from './platform-notice-store.js';

test('PlatformNoticeStore supports archiveOlder, qqGroup, requireRead, and persistent offline delivery', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-notices-'));
  try {
    const store = new PlatformNoticeStore(dir);
    const oldItem = store.publish({ title: 'Legacy v2.5.28', text: 'Old notice' });
    assert.equal(store.unread('user_offline').length, 1);

    const active = store.publish({
      title: 'Agent 协作室 v2.5.51 全量能力公告',
      text: 'Detailed promo text',
      by: 'admin',
      qqGroup: '623494774',
      requireRead: true,
      minReadSec: 5,
      archiveOlder: true,
    });

    assert.equal(active.qqGroup, '623494774');
    assert.equal(active.requireRead, true);
    assert.equal(active.minReadSec, 5);

    const unreadForOffline = store.unread('user_offline');
    assert.equal(unreadForOffline.length, 1);
    assert.equal(unreadForOffline[0].id, active.id);
    assert.equal(unreadForOffline[0].qqGroup, '623494774');
    assert.equal(unreadForOffline[0].requireRead, true);

    const all = store.all();
    assert.equal(all.length, 2);
    assert.equal(all[0].id, active.id);
    assert.equal(all[1].id, oldItem.id);
    assert.equal(all[1].archived, true);

    const ack = store.markRead('user_offline', [active.id]);
    assert.equal(ack.ok, true);
    assert.equal(store.unread('user_offline').length, 0);

    // Reload from disk to verify persistence across restarts and future brand-new users
    const reloaded = new PlatformNoticeStore(dir);
    assert.equal(reloaded.unread('user_offline').length, 0);
    const unreadForFutureUser = reloaded.unread('user_future_signup');
    assert.equal(unreadForFutureUser.length, 1);
    assert.equal(unreadForFutureUser[0].id, active.id);

    assert.equal(reloaded.remove(oldItem.id), true);
    assert.equal(reloaded.all().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
