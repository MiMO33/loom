import { useEffect, useState } from 'react';

export type Lang = 'zh' | 'en';

const STORAGE_KEY = 'loom.lang';
const EVENT_NAME = 'loom:lang-changed';

let currentLang: Lang | null = null;

export function getInitialLang(): Lang {
  if (currentLang) return currentLang;
  if (typeof window !== 'undefined') {
    const param = new URLSearchParams(window.location.search).get('lang');
    if (param === 'en' || param === 'zh') {
      currentLang = param;
      return param;
    }
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'en' || saved === 'zh') {
        currentLang = saved;
        return saved;
      }
    } catch {
      // ignore storage errors
    }
  }
  currentLang = 'zh';
  return 'zh';
}

export function applyDocumentLang(lang: Lang) {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
  document.title = lang === 'en' ? 'Loom · Agent Workspace' : 'Loom · Agent 任务看板';
}

export function setAppLang(next: Lang) {
  currentLang = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // ignore storage errors
  }
  applyDocumentLang(next);
  if (typeof window !== 'undefined') {
    const url = new URL(window.location.href);
    if (url.searchParams.has('lang')) {
      url.searchParams.set('lang', next);
      window.history.replaceState(null, '', url.toString());
    }
    window.dispatchEvent(new CustomEvent<Lang>(EVENT_NAME, { detail: next }));
  }
}

export function useLang(): [Lang, (next: Lang) => void] {
  const [lang, setLang] = useState<Lang>(() => getInitialLang());

  useEffect(() => {
    applyDocumentLang(lang);
  }, [lang]);

  useEffect(() => {
    const handler = (event: Event) => {
      const next = (event as CustomEvent<Lang>).detail;
      if (next === 'en' || next === 'zh') setLang(next);
    };
    window.addEventListener(EVENT_NAME, handler);
    return () => window.removeEventListener(EVENT_NAME, handler);
  }, []);

  return [lang, setAppLang];
}

export function localizeTaskStatus(status: string | undefined, lang: Lang): string {
  const raw = status || '未开始';
  if (lang === 'zh') return raw;
  switch (raw) {
    case '进行中':
      return 'In Progress';
    case '审阅中':
      return 'In Review';
    case '未开始':
      return 'Not Started';
    case '已完成':
      return 'Done';
    case '其他':
      return 'Other';
    default:
      return raw;
  }
}

export function localizeTaskCategory(category: string | undefined, lang: Lang): string {
  if (!category) return '';
  switch (category) {
    case '💼 ASA':
      return lang === 'en' ? '💼 Work' : '💼 工作';
    case '📚 学习':
      return lang === 'en' ? '📚 Study' : '📚 学习';
    case '🏠 日常':
      return lang === 'en' ? '🏠 Life' : '🏠 日常';
    default:
      return category;
  }
}

export function localizeTaskPriority(priority: string | undefined, lang: Lang): string {
  if (!priority) return '';
  if (lang === 'zh') return priority;
  switch (priority) {
    case '高':
      return 'High';
    case '中':
      return 'Medium';
    case '低':
      return 'Low';
    default:
      return priority;
  }
}

export function localizeSessionRelation(relation: string | undefined, lang: Lang): string {
  const raw = relation || '';
  if (lang === 'zh') return raw;
  if (raw === '主会话') return 'Root session';
  if (raw === '独立会话') return 'Standalone';
  const forkMatch = raw.match(/^fork 自「(.+)」$/);
  if (forkMatch) return `Forked from "${forkMatch[1]}"`;
  const subMatch = raw.match(/^由「(.+)」派发子任务$/);
  if (subMatch) return `Sub-task of "${subMatch[1]}"`;
  const dispMatch = raw.match(/^由「(.+)」派发$/);
  if (dispMatch) return `Dispatched from "${dispMatch[1]}"`;
  return raw;
}
