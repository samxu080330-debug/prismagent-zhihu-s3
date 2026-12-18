import { setCompetitionReact } from '../ui/competitionReact'
import { App } from './App'
import './app.css'

// 发布页沿用桌面与手机定稿的同一个 React 实例。
export function mount(React: typeof import('react')) {
  setCompetitionReact(() => React)
  return <App />
}
