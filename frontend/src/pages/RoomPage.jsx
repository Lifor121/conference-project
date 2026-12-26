import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import PreJoinScreen from '../components/PreJoinScreen.jsx'
import RoomView from '../components/RoomView.jsx'

export default function RoomPage() {
  const { roomId } = useParams()
  const navigate = useNavigate()
  const [session, setSession] = useState(null)
  const [preJoinMedia, setPreJoinMedia] = useState(null)
  const sessionRef = useRef(null)
  const preJoinMediaRef = useRef(null)
  useEffect(() => { sessionRef.current = session }, [session])
  useEffect(() => { preJoinMediaRef.current = preJoinMedia }, [preJoinMedia])

  // уход со страницы (назад/вперёд по истории) не должен оставлять камеру включённой
  useEffect(() => () => {
    sessionRef.current?.stream?.getTracks().forEach((t) => t.stop())
    preJoinMediaRef.current?.audioTrack?.stop?.()
    preJoinMediaRef.current?.videoTrack?.stop?.()
  }, [])

  function handleJoin(nextSession) {
    setPreJoinMedia(null)
    setSession(nextSession)
  }

  function handleLeave(handoff) {
    const kept = new Set([handoff?.audioTrack, handoff?.videoTrack].filter(Boolean))
    session?.stream?.getTracks().forEach((t) => {
      if (!kept.has(t)) t.stop()
    })
    setPreJoinMedia(handoff ?? null)
    setSession(null)
  }

  if (!session) {
    return (
      <PreJoinScreen
        roomId={roomId}
        initialMedia={preJoinMedia}
        onJoin={handleJoin}
        onGoHome={() => navigate('/')}
      />
    )
  }

  return <RoomView session={session} onLeave={handleLeave} />
}
