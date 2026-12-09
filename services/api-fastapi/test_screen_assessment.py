import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from pydantic import ValidationError
from app import main


class AssessmentTests(unittest.IsolatedAsyncioTestCase):
    async def test_answers_keep_order_and_reject_incomplete_output(self):
        req = main.AssessmentBatch(questions=["First?", "Second?"])
        with patch.object(main, "start_call", new_callable=AsyncMock), patch.object(
            main.llm, "complete", new_callable=AsyncMock
        ) as model:
            model.return_value = '{"answers":["first","second"]}'
            request = SimpleNamespace(state=SimpleNamespace(subscription={"id": 1}))
            self.assertEqual(await main.assessment_answers(req, request, "tester"), {"answers": ["first", "second"]})
            model.return_value = '{"answers":["first"]}'
            with self.assertRaises(HTTPException) as error:
                await main.assessment_answers(req, request, "tester")
            self.assertEqual(error.exception.status_code, 502)

    async def test_no_plan_never_starts_a_call_or_requests_answers(self):
        with patch.object(main, "start_call", new_callable=AsyncMock) as start, patch.object(
            main.llm, "complete", new_callable=AsyncMock
        ) as model, self.assertRaises(HTTPException) as error:
            await main.assessment_answers(main.AssessmentBatch(questions=["First?"]),
                                          SimpleNamespace(state=SimpleNamespace(subscription=None)), "tester")
        self.assertEqual(error.exception.status_code, 402)
        start.assert_not_awaited()
        model.assert_not_awaited()

    def test_empty_or_overlong_questions_are_rejected(self):
        for questions in ([], [""], ["a" * 3501]):
            with self.assertRaises(ValidationError):
                main.AssessmentBatch(questions=questions)

    async def test_screen_answer_validates_image_and_streams_tokens(self):
        with self.assertRaises(HTTPException) as err:
            await main.screen_answer(
                main.ScreenAnswerRequest(image="not-an-image" * 5),
                SimpleNamespace(state=SimpleNamespace(subscription={"id": 1})),
                "tester",
            )
        self.assertEqual(err.exception.status_code, 422)

        async def fake_stream(*args, **kwargs):
            yield "Option B "
            yield "is correct."

        with patch.object(main, "start_call", new_callable=AsyncMock), patch.object(
            main.llm, "stream_vision_chat", side_effect=fake_stream
        ), patch.object(main.history_module, "save_interview_event"):
            resp = await main.screen_answer(
                main.ScreenAnswerRequest(image="data:image/jpeg;base64," + "A" * 40),
                SimpleNamespace(state=SimpleNamespace(subscription={"id": 1})),
                "tester",
            )
            chunks = []
            async for chunk in resp.body_iterator:
                chunks.append(chunk)
            body = "".join(chunks)
            self.assertIn("event: question", body)
            self.assertIn("Option B ", body)
            self.assertIn("event: done", body)
