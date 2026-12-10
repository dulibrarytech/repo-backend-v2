'use strict';

const tables = require('../../../config/db_tables');

exports.up = async function up(knex) {
    if (await knex.schema.hasColumn(tables.objects, 'pdf_page_count')) return;
    await knex.schema.alterTable(tables.objects, (t) => {
        t.integer('pdf_page_count').unsigned().nullable();
    });
};

exports.down = async function down(knex) {
    if (!(await knex.schema.hasColumn(tables.objects, 'pdf_page_count'))) return;
    await knex.schema.alterTable(tables.objects, (t) => {
        t.dropColumn('pdf_page_count');
    });
};
