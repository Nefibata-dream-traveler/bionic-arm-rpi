"""Landmark-to-joint mapping inherited from the original arm prototype."""

import math


CENTER = [90.0] * 12
FINGER_CHAINS = ((1, 2, 3, 4), (5, 6, 7, 8), (9, 10, 11, 12),
                 (13, 14, 15, 16), (17, 18, 19, 20))


def clamp(value, low=0.0, high=180.0):
    return max(low, min(high, value))


def angle(a, b, c):
    ab = (a.x - b.x, a.y - b.y, a.z - b.z)
    cb = (c.x - b.x, c.y - b.y, c.z - b.z)
    dot = sum(x * y for x, y in zip(ab, cb))
    den = math.sqrt(sum(x * x for x in ab) * sum(x * x for x in cb))
    if den < 1e-8:
        return 180.0
    return math.degrees(math.acos(max(-1.0, min(1.0, dot / den))))


def visible(*points):
    return all(getattr(point, "visibility", 1.0) >= 0.45 for point in points)


def hand_targets(points):
    target = {}
    for index, chain in enumerate(FINGER_CHAINS):
        target[index] = clamp((180.0 - angle(points[chain[0]], points[chain[1]], points[chain[2]])) * 2.0)
    target[5] = clamp(90.0 + math.degrees(math.atan2(points[17].y - points[5].y, points[17].x - points[5].x)))
    target[6] = clamp(90.0 + (points[9].y - points[0].y) * 180.0)
    return target


def choose_side(pose, side):
    if side == "right":
        return True
    if side == "left":
        return False
    right = (pose[12].visibility + pose[14].visibility) if pose else 0.0
    left = (pose[11].visibility + pose[13].visibility) if pose else 0.0
    return right >= left


def arm_targets(pose, side):
    right = choose_side(pose, side)
    shoulder = pose[12 if right else 11]
    elbow = pose[14 if right else 13]
    wrist = pose[16 if right else 15]
    if not visible(shoulder, elbow, wrist):
        return {}
    shoulder_yaw = math.degrees(math.atan2(elbow.x - shoulder.x, elbow.y - shoulder.y))
    shoulder_pitch = (shoulder.y - elbow.y) * 180.0 + 90.0
    elbow_flex = angle(shoulder, elbow, wrist)
    forearm_roll = math.degrees(math.atan2(wrist.y - elbow.y, wrist.x - elbow.x))
    end_posture = (wrist.z - shoulder.z) * 300.0 + 90.0
    return {
        7: clamp(90.0 + shoulder_yaw),
        8: clamp(shoulder_pitch),
        9: clamp(180.0 - elbow_flex),
        10: clamp(90.0 + forearm_roll),
        11: clamp(end_posture),
    }


def targets_from_result(result, side):
    target = {}
    pose = result.pose_landmarks.landmark if result.pose_landmarks else None
    right = choose_side(pose, side)
    hand = result.right_hand_landmarks if right else result.left_hand_landmarks
    if pose is None and side == "auto" and hand is None:
        hand = result.left_hand_landmarks
    if hand:
        target.update(hand_targets(hand.landmark))
    if result.pose_landmarks:
        target.update(arm_targets(result.pose_landmarks.landmark, side))
    return target, bool(hand), bool(target.keys() & {7, 8, 9, 10, 11})

