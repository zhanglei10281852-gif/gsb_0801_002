import { useEffect, useRef } from 'react';
import type { ResolvedMedia } from '../media/mediaService';
import { microsecondsToSeconds, type MicrosecondString } from '../model/time';

interface MediaPlayerProps {
  media: ResolvedMedia;
  startPosition: MicrosecondString;
  onTimeUpdate(seconds: number): void;
  onSeek(position: MicrosecondString): void;
  registerSeek(seek: (seconds: number) => void): void;
}

export function MediaPlayer({
  media,
  startPosition,
  onTimeUpdate,
  onSeek,
  registerSeek
}: MediaPlayerProps) {
  const ref = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const startedRef = useRef(false);
  const isVideo = media.type.startsWith('video/') || !media.type.startsWith('audio/');

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const handleTimeUpdate = () => onTimeUpdate(element.currentTime);
    const handleSeeked = () => onSeek(Math.round(element.currentTime * 1_000_000).toString() as MicrosecondString);
    element.addEventListener('timeupdate', handleTimeUpdate);
    element.addEventListener('seeked', handleSeeked);
    return () => {
      element.removeEventListener('timeupdate', handleTimeUpdate);
      element.removeEventListener('seeked', handleSeeked);
    };
  }, [onSeek, onTimeUpdate]);

  useEffect(() => {
    registerSeek((seconds: number) => {
      if (ref.current) ref.current.currentTime = seconds;
    });
  }, [registerSeek]);

  useEffect(() => {
    const element = ref.current;
    if (!element || startedRef.current) return;
    const applyStart = () => {
      element.currentTime = microsecondsToSeconds(startPosition);
      startedRef.current = true;
    };
    element.addEventListener('loadedmetadata', applyStart, { once: true });
    return () => element.removeEventListener('loadedmetadata', applyStart);
  }, [startPosition]);

  if (isVideo) {
    return <video ref={ref} src={media.url} controls playsInline />;
  }
  return <audio ref={ref} src={media.url} controls />;
}
