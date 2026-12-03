import { useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import PreJoinScreen from '../components/PreJoinScreen.jsx'
import RoomView from '../components/RoomView.jsx'

export default function RoomPage() {
  const { roomId } = useParams()
  const [session, setSession] = useState(null)
  const sessionRef = useRef(null)
  useEffect(() => { sessionRef.current = session }, [session])

  // уход со страницы (назад/вперёд по истории) не должен оставлять камеру включённой
  useEffect(() => () => {
    sessionRef.current?.stream?.getTracks().forEach((t) => t.stop())
  }, [])

  if (!session) {
    return <PreJoinScreen roomId={roomId} onJoin={setSession} />
  }

  function handleLeave() {
    session.stream?.getTracks().forEach((t) => t.stop())
    setSession(null)
  }

  return <RoomView session={session} onLeave={handleLeave} />
}
