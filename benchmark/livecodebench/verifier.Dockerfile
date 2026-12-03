FROM {image}
COPY evaluator/ /grader/
RUN pip install --no-deps --require-hashes -r /grader/requirements.txt
COPY hidden.json grade.py test.sh /tests/
