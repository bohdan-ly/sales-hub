"""Transcribe a sales-call audio file to a structured transcript via the Gemini API."""

import os
import sys
import time
from enum import Enum
from pathlib import Path

from pydantic import BaseModel

MODEL = "gemini-3.5-flash"

AUDIO_EXTENSIONS = {".mp3", ".wav", ".m4a", ".mp4", ".mpeg", ".mpga", ".webm", ".flac", ".ogg"}


def is_audio_file(path: Path) -> bool:
    return path.suffix.lower() in AUDIO_EXTENSIONS


class SalesIntent(str, Enum):
    DISCOVERY = "discovery"
    OBJECTION = "objection"
    PRICING = "pricing"
    COMPETITOR = "competitor"
    BUYING_SIGNAL = "buying_signal"
    NEXT_STEPS = "next_steps"
    RAPPORT = "rapport"
    OTHER = "other"


class AcousticObservation(BaseModel):
    signal: str  # e.g. "hesitation", "flat tone", "raised pace/urgency"
    rationale: str  # what was audibly heard that justifies the signal


class TranscriptSegment(BaseModel):
    start_time: str  # "MM:SS" — timestamps as strings are more reliable than floats
    end_time: str
    speaker: str  # "Agent" / "Customer", or "Speaker 1" if roles are unclear
    text: str  # verbatim
    intent_tags: list[SalesIntent]
    acoustic_notes: list[AcousticObservation]  # empty when nothing notable


class CallTranscription(BaseModel):
    summary: str
    speakers: list[str]
    segments: list[TranscriptSegment]
    overall_acoustic_assessment: str  # vocal-inflection read on true customer friction points


SYSTEM_INSTRUCTION = (
    "You are an expert sales-call transcriptionist. Transcribe the call verbatim, "
    "label each speaker consistently, and timestamp every segment. Listen carefully "
    "to vocal inflections — hesitation, pauses, tone shifts, pace, and urgency — to "
    "determine the customer's true friction points, and record what you heard as "
    "acoustic observations with rationales. Tag each segment with the sales intents "
    "it expresses. Report only what is actually audible; never invent content."
)


def transcribe_audio(audio_path: Path) -> CallTranscription:
    if not os.environ.get("GEMINI_API_KEY"):
        sys.exit(
            "GEMINI_API_KEY is not set — required to transcribe audio.\n"
            "Copy .env.example to .env and fill it in, or pass a .txt/.md transcript instead."
        )

    from google import genai
    from google.genai import types

    client = genai.Client()

    print(f"[sales-call-analyzer] uploading {audio_path.name} to the Gemini File API...")
    uploaded = client.files.upload(file=audio_path)
    try:
        # Uploaded audio must reach ACTIVE state before it can be referenced.
        deadline = time.time() + 120
        while uploaded.state and uploaded.state.name == "PROCESSING":
            if time.time() > deadline:
                sys.exit("Gemini file processing timed out after 120s.")
            time.sleep(2)
            uploaded = client.files.get(name=uploaded.name)
        if uploaded.state and uploaded.state.name == "FAILED":
            sys.exit("Gemini failed to process the uploaded audio file.")

        print(f"[sales-call-analyzer] transcribing with {MODEL}...")
        response = client.models.generate_content(
            model=MODEL,
            contents=[
                "Transcribe this sales call into the structured schema.",
                uploaded,
            ],
            config=types.GenerateContentConfig(
                system_instruction=SYSTEM_INSTRUCTION,
                response_mime_type="application/json",
                response_schema=CallTranscription,
            ),
        )
    finally:
        # Data hygiene: never leave call audio behind in the File API.
        client.files.delete(name=uploaded.name)

    transcription = response.parsed
    if transcription is None:
        transcription = CallTranscription.model_validate_json(response.text)
    return transcription


def render_transcript(transcription: CallTranscription) -> str:
    """Render the structured transcription as plain text for the Claude analyzer."""
    lines = [f"Call summary: {transcription.summary}", ""]
    for seg in transcription.segments:
        tags = f" [{', '.join(t.value for t in seg.intent_tags)}]" if seg.intent_tags else ""
        lines.append(f"[{seg.start_time}-{seg.end_time}] {seg.speaker}{tags}: {seg.text}")
        for note in seg.acoustic_notes:
            lines.append(f"    (audio: {note.signal} — {note.rationale})")
    lines += ["", f"Overall acoustic assessment: {transcription.overall_acoustic_assessment}"]
    return "\n".join(lines)
