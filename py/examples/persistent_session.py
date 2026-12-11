"""Pattern B example: persistent bidirectional `agy --input-format stream-json` session."""

from __future__ import annotations

from agy_stream_kit import AgySession


def main() -> None:
    with AgySession(effort="low") as session:
        print("=== Turn 1 ===")
        r1 = session.send(
            "Remember the number 4271 and reply with: STORED",
            timeout_s=120.0,
            on_text_delta=lambda d: print(d, end="", flush=True),
        )
        print(f"\n[conv={r1.conversation_id}]\n")

        print("=== Turn 2 (warm process) ===")
        session.send(
            "Multiply that number by 2 and output only the result.",
            timeout_s=120.0,
            on_text_delta=lambda d: print(d, end="", flush=True),
        )
        print()


if __name__ == "__main__":
    main()
