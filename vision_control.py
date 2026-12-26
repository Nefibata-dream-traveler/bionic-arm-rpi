"""Run optional local MediaPipe vision and drive PCA9685 without STM32."""

import argparse
import signal
import time
from contextlib import ExitStack
from pathlib import Path

from controller import DEFAULT_CONFIG, create_controller
from tracking import targets_from_result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--arm", action="store_true", help="Enable outputs and start following at startup")
    parser.add_argument("--camera", type=int, default=0, help="V4L2/USB camera index")
    parser.add_argument("--side", choices=("auto", "left", "right"), default="auto")
    parser.add_argument("--send-hz", type=float, default=20)
    parser.add_argument("--model-complexity", type=int, choices=(0, 1, 2), default=0)
    parser.add_argument("--no-display", action="store_true")
    args = parser.parse_args()
    if not 1 <= args.send_hz <= 50:
        parser.error("--send-hz must be between 1 and 50")
    try:
        import cv2
        import mediapipe as mp
    except ImportError as exc:
        raise SystemExit("Install optional vision dependencies in a clean venv: requirements-vision.txt") from exc
    if not hasattr(mp, "solutions"):
        raise SystemExit("This entry uses legacy Holistic; install versions from requirements-vision.txt")

    stopping = False

    def stop(signum, frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    with ExitStack() as resources:
        camera = cv2.VideoCapture(args.camera)
        resources.callback(camera.release)
        if not camera.isOpened():
            raise SystemExit("Could not open USB/V4L2 camera; check --camera index")
        camera.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
        camera.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
        if not args.no_display:
            resources.callback(cv2.destroyAllWindows)
        holistic = mp.solutions.holistic.Holistic(
            model_complexity=args.model_complexity, smooth_landmarks=True,
            enable_segmentation=False, min_detection_confidence=0.6, min_tracking_confidence=0.6)
        resources.callback(holistic.close)
        controller = create_controller(args.config, args.dry_run)
        resources.callback(controller.close)
        previous = [joint["center_deg"] for joint in controller.joints]
        following = args.arm
        if args.arm:
            controller.command("arm")
        print("q quit | a arm/follow | c center/pause | e estop | r reset (leaves outputs disabled)")
        next_send = 0
        while not stopping:
            ok, frame = camera.read()
            if not ok:
                # Worker still enforces the watchdog when capture/inference stalls.
                controller.command("hold") if controller.snapshot()["armed"] else None
                time.sleep(0.05)
                continue
            # Process unmirrored input so left/right labels refer to the real person.
            result = holistic.process(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
            target, has_hand, has_arm = targets_from_result(result, args.side)
            status = controller.snapshot()
            if status["estopped"]:
                following = False
            now = time.monotonic()
            if following and status["armed"] and now >= next_send:
                if target:
                    previous = [max(j["min_deg"], min(j["max_deg"], old + 0.3 * (target.get(i, old) - old)))
                                for i, (j, old) in enumerate(zip(controller.joints, previous))]
                    controller.command("follow", previous)
                else:
                    controller.command("hold")
                    previous = controller.snapshot()["angles"]
                next_send = now + 1 / args.send_hz
            if args.no_display:
                continue
            drawer = mp.solutions.drawing_utils
            for landmarks, connections in (
                (result.pose_landmarks, mp.solutions.holistic.POSE_CONNECTIONS),
                (result.right_hand_landmarks, mp.solutions.holistic.HAND_CONNECTIONS),
                (result.left_hand_landmarks, mp.solutions.holistic.HAND_CONNECTIONS),
            ):
                if landmarks:
                    drawer.draw_landmarks(frame, landmarks, connections)
            cv2.putText(frame, "HAND %s ARM %s | %s" % (has_hand, has_arm, status["state"]),
                        (10, 25), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 220, 255), 2)
            cv2.imshow("Raspberry Pi 5 Arm", frame)
            key = cv2.waitKey(1) & 0xFF
            try:
                if key == ord("q"):
                    break
                if key == ord("e"):
                    following = False
                    controller.command("estop")
                elif key == ord("r"):
                    following = False
                    controller.command("reset")
                elif key == ord("c"):
                    following = False
                    controller.command("center")
                    previous = [joint["center_deg"] for joint in controller.joints]
                elif key == ord("a"):
                    controller.command("arm")
                    previous = controller.snapshot()["angles"]
                    following = True
            except ValueError as exc:
                print(exc)


if __name__ == "__main__":
    main()
