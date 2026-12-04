import { useEffect, useState } from 'react';
import { db } from '../lib/db.js';
import { useAuth } from '../lib/auth.jsx';
import { subscribePush, currentPushSubscription, pushSupported } from '../lib/push.js';
import PageHeader from '../components/PageHeader.jsx';
import Spinner from '../components/Spinner.jsx';

// 설정 화면에는 관리자가 자유롭게 바꾸는 템플릿 제목 대신, 상황을 바로 알 수 있는 고정 이름을 보여준다.
const EVENT_LABELS = {
  group_invite: '그룹 초대',
  settlement_request: '그룹 정산 요청',
  recurring_registered: '반복 항목 등록',
  co_leader_assigned: '공동 총무 지정',
};

// 같은 토글로 함께 켜고 끄는 변형 알림(변형 키 → 기본 키)
const LINKED_KEYS = { co_leader_assigned_pool: 'co_leader_assigned' };

function Toggle({ on, onClick, disabled, label }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
      className={`ios-toggle${on ? ' on' : ''}`} onClick={onClick}>
      <span className="ios-toggle-knob" />
    </button>
  );
}

export default function SettingsNotifications() {
  const { user } = useAuth();
  const [loading, setLoading] = useState(true);
  const [pushEnabled, setPushEnabledState] = useState(false);
  const [templates, setTemplates] = useState([]);
  const [prefs, setPrefs] = useState({}); // event_key -> boolean
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    Promise.all([
      db.getNotificationSettings().catch(() => null),
      db.listNotificationTemplates().catch(() => []),
      db.listNotificationEventPrefs().catch(() => []),
    ]).then(([settings, tpls, prefRows]) => {
      setPushEnabledState(!!settings?.push_enabled);
      // 공금 그룹용 변형 템플릿(…_pool, 0140)은 기본 항목 토글로 함께 켜고 끔
      setTemplates((tpls || []).filter((t) => t.active && !LINKED_KEYS[t.event_key]));
      const m = {};
      (prefRows || []).forEach((p) => { m[p.event_key] = p.enabled; });
      setPrefs(m);
    }).finally(() => setLoading(false));
  }, []);

  const togglePush = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (!pushEnabled) {
        if (!pushSupported()) throw new Error('이 브라우저는 푸시 알림을 지원하지 않습니다.');
        const sub = await subscribePush();
        await db.addPushSubscription(user.id, sub);
        await db.setPushEnabled(user.id, true);
        setPushEnabledState(true);
      } else {
        // 같은 기기를 다른 계정도 쓰고 있을 수 있어, 브라우저 구독 자체는 해제하지 않고 이 계정의 등록만 지운다
        const sub = await currentPushSubscription();
        if (sub?.endpoint) await db.removePushSubscription(sub.endpoint).catch(() => {});
        await db.setPushEnabled(user.id, false);
        setPushEnabledState(false);
      }
    } catch (e) { alert(e.message); } finally { setBusy(false); }
  };

  const toggleEvent = async (eventKey) => {
    if (busy) return;
    const next = !(prefs[eventKey] ?? true);
    setPrefs((prev) => ({ ...prev, [eventKey]: next }));
    try {
      await db.setNotificationEventPref(user.id, eventKey, next);
      const linked = Object.keys(LINKED_KEYS).filter((k) => LINKED_KEYS[k] === eventKey);
      for (const k of linked) await db.setNotificationEventPref(user.id, k, next).catch(() => {});
    }
    catch (e) { alert(e.message); setPrefs((prev) => ({ ...prev, [eventKey]: !next })); }
  };

  if (loading) return <Spinner />;

  return (
    <div style={{ padding: '44px 0 12px' }}>
      <PageHeader title="알림 관리" flat />

      <div style={{ background: 'var(--k-bg-fff)', borderRadius: 18, boxShadow: '0 4px 16px rgb(var(--k-sh) / calc(.05 * var(--k-sha)))', padding: '14px 16px', marginTop: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <div style={{ fontSize: 13.75, fontWeight: 700, color: 'var(--k-tx-191722)' }}>푸시 알림</div>
            <div style={{ marginTop: 2, fontSize: 11.5, color: 'var(--k-tx-a29ead)' }}>기기로 알림을 받습니다. 꺼도 알림 탭에는 계속 쌓여요.</div>
          </div>
          <Toggle on={pushEnabled} onClick={togglePush} disabled={busy} label="푸시 알림" />
        </div>
      </div>

      {pushEnabled && (
        <div style={{ marginTop: 18 }}>
          {templates.length === 0 ? (
            <div className="small muted">설정 가능한 알림 상황이 없습니다.</div>
          ) : (
            <div className="tx-daycard">
              {templates.map((t, i) => {
                const label = EVENT_LABELS[t.event_key] || t.title_template || t.event_key;
                return (
                  <div key={t.event_key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '13px 14px', borderTop: i === 0 ? 'none' : '1.5px solid var(--k-divider)' }}>
                    <span style={{ width: 32, height: 32, borderRadius: 10, flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 15, background: t.color || 'var(--k-bg-f4f2f0)' }}>
                      {t.emoji || '🔔'}
                    </span>
                    <span style={{ flex: 1, fontSize: 13.25, fontWeight: 600, color: 'var(--k-tx-191722)' }}>{label}</span>
                    <Toggle on={prefs[t.event_key] ?? true} onClick={() => toggleEvent(t.event_key)} disabled={busy} label={label} />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
