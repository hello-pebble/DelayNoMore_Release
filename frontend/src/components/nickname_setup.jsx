import React, { useState } from 'react';
import { validateNickname } from '../nickname';

// 마이페이지의 닉네임 변경 오버레이. 표시 이름 변경은 데이터 소유권을 바꾸지 않는다.
export default function NicknameSetup({ initialValue = '', onSubmit, onCancel }) {
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState('');

  const handleSubmit = (e) => {
    e.preventDefault();
    const result = validateNickname(value);
    if (!result.isValid) {
      setError(result.error);
      return;
    }
    onSubmit(result.value);
  };

  return (
    <div
      style={{
        width: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px'
      }}
    >
      <form
        onSubmit={handleSubmit}
        className="animate-fade-in"
        style={{
          width: '100%',
          maxWidth: '400px',
          background: 'var(--bg-card)',
          border: '1px solid var(--border)',
          borderRadius: '12px',
          padding: '20px',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ fontSize: '18px', fontWeight: 700 }}>닉네임 변경</div>
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              aria-label="닉네임 변경 닫기"
              style={{
                width: '40px', minHeight: '40px', padding: 0,
                border: 'none', borderRadius: '8px', background: 'transparent',
                color: 'var(--text-muted)', fontSize: '24px', cursor: 'pointer'
              }}
            >
              ×
            </button>
          )}
        </div>
        <div style={{ fontSize: '13px', color: 'var(--text-muted)', lineHeight: 1.6 }}>
          닉네임을 바꿔도 계획·회고는 그대로 유지돼요.
        </div>
        <input
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError('');
          }}
          placeholder="한글·영문·숫자 2~20자"
          autoFocus
          style={{
            padding: '10px 12px',
            border: `1px solid ${error ? 'var(--danger)' : 'var(--border)'}`,
            borderRadius: '8px',
            // 16px 미만이면 iOS Safari가 포커스 시 화면을 확대한다 — 모바일 전용 화면이라 16px 고정.
            fontSize: '16px',
            outline: 'none'
          }}
        />
        {error && (
          <div style={{ fontSize: '12px', color: 'var(--danger)' }}>{error}</div>
        )}
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            type="submit"
            style={{
              flex: 1,
              padding: '10px 0',
              background: 'var(--primary)',
              color: '#fff',
              border: 'none',
              borderRadius: '8px',
              fontSize: '15px',
              fontWeight: 600,
              cursor: 'pointer'
            }}
          >
            저장하기
          </button>
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              style={{
                padding: '10px 16px',
                background: 'var(--bg-card)',
                color: 'var(--text-muted)',
                border: '1px solid var(--border)',
                borderRadius: '8px',
                fontSize: '15px',
                cursor: 'pointer'
              }}
            >
              취소
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
